// The app server that answers /f/channels/pos/*. A POS UI extension has no
// relative URL to its app, so the owner sets this before `shopify app deploy`.
// It must equal application_url in shopify.app.toml (and the server's APP_URL),
// https, no trailing slash. Nothing here is a secret.
export const backend = "https://REPLACE_ME_APP_HOST";
