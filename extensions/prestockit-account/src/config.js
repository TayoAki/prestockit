// The public origin of the PreStockIt server: the same value as APP_URL on
// the server and application_url in shopify.app.toml. Https, no trailing
// slash, no path. It is not a secret.
//
// Customer account extensions run on Shopify's domain and have no relative
// path to the app, so the origin is fixed at build time. While this is the
// placeholder the block makes no request and renders nothing.
export const APP_URL = "https://REPLACE_ME_APP_HOST";
