// ============================================================
//  Auth middleware
//  verifyToken  -> JWT/session verify করে req.user বসায় (401/403)
//  verifyRole   -> role check করে (customer/vendor/admin)
//  verifyAdmin  -> একটাই middleware: verify + admin role check
// ============================================================
const { ApiError, findUserById } = require("../utils/helpers");

// "better-auth/node" is ESM-only: load lazily via dynamic import() (cached).
let fromNodeHeadersPromise = null;
function loadFromNodeHeaders() {
  if (!fromNodeHeadersPromise) {
    fromNodeHeadersPromise = import("better-auth/node").then((m) => m.fromNodeHeaders);
  }
  return fromNodeHeadersPromise;
}

// JWT verification middleware (Assignment 9 §18):
// 1. If an Authorization: Bearer <jwt> header is present, verify it with
//    Better Auth's JWT plugin (auth.api.verifyJWT checks signature against
//    the JWKS stored by the plugin, plus issuer/expiry claims).
// 2. Otherwise fall back to the Better Auth session cookie.
// Either way the trusted user record (role, blocked status, subscription)
// is loaded fresh from MongoDB - frontend-supplied roles are never trusted.
function createAuthMiddleware(auth, db) {
  async function verifyToken(req, res, next) {
    try {
      let userId = null;

      const authHeader = req.headers.authorization || "";
      if (authHeader.startsWith("Bearer ")) {
        const token = authHeader.slice("Bearer ".length).trim();
        if (!token) throw new ApiError(401, "Missing authentication token");
        const result = await auth.api.verifyJWT({ body: { token } });
        const payload = result?.payload || result;
        if (!payload?.sub) throw new ApiError(401, "Invalid or expired token");
        userId = payload.sub;
      } else {
        const fromNodeHeaders = await loadFromNodeHeaders();
        const session = await auth.api.getSession({
          headers: fromNodeHeaders(req.headers),
        });
        userId = session?.user?.id || null;
        if (!userId) throw new ApiError(401, "Unauthorized");
      }

      const user = await findUserById(db, userId);
      if (!user) throw new ApiError(401, "Unauthorized");
      if (user.isBlocked) throw new ApiError(403, "Your account has been blocked");
      req.user = user;
      req.userId = user._id ? user._id.toString() : String(user.id || userId);
      next();
    } catch (err) {
      next(err instanceof ApiError ? err : new ApiError(401, "Unauthorized"));
    }
  }

  function verifyRole(...roles) {
    return (req, res, next) => {
      if (!req.user) return next(new ApiError(401, "Unauthorized"));
      if (!roles.includes(req.user.role)) {
        return next(new ApiError(403, "Forbidden: insufficient permissions"));
      }
      next();
    };
  }

  // Admin-only guard (single middleware): verifies the Better Auth JWT /
  // session exactly like verifyToken, then loads the LIVE user record from
  // MongoDB and requires role === "admin". Checking the DB record (rather
  // than trusting a role claim embedded in the token at issuance time)
  // means demoted/blocked admins lose access immediately, and invalid or
  // expired tokens correctly yield 401 (never 500).
  function verifyAdmin(req, res, next) {
    verifyToken(req, res, (err) => {
      if (err) return next(err);
      if (req.user.role !== "admin") {
        return next(new ApiError(403, "Admin access required"));
      }
      next();
    });
  }

  return { verifyToken, verifyRole, verifyAdmin };
}

module.exports = { createAuthMiddleware };
