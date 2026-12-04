import { route } from "../lib/vercel.mjs";

// Catch-all: every /api/* request lands here, so the deployment stays at one
// serverless function (Hobby plan allows 12).
export default route();
