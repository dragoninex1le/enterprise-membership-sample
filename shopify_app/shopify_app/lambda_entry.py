"""Lambda entry for the Shopify app's function. The app has nothing to start, so no lifespan."""

from mangum import Mangum

from shopify_app.web import build

handler = Mangum(build(), lifespan="off")
