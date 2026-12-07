import { route } from "../lib/vercel.mjs";

// One function for every /api/* request. vercel.json rewrites /api/(.*) here,
// which keeps the deployment at a single serverless function (the Hobby plan
// allows 12). The handler reads the original path from req.url.
export default route();
