// The public address of this website (server-side only), without a trailing slash.
export const siteUrl = () => (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "");
