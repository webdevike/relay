// Media copies from authorized Reviews and Board ticket reads, never a URL proxy:
// GET/HEAD /reviews/media/<file>/<token> opens only a file the host minted for a paired device.

import { serveBlob } from "../drops/serve";
import type { ReviewsRelaying, TicketsRelaying } from "../seams";

export function handleReviewsMedia(reviews: ReviewsRelaying | null, request: Request, path: string, tickets?: TicketsRelaying | null): Response {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed", { status: 405 });
  const [, , , name, token, ...rest] = path.split("/");
  const blob = name === undefined || token === undefined || rest.length > 0 ? null :
    reviews?.openMedia(name, token) ?? tickets?.openMedia?.(name, token) ?? null;
  if (blob === null) return new Response("not found", { status: 404 });
  const response = serveBlob(request, blob);
  response.headers.set("cache-control", "private, max-age=31536000, immutable");
  response.headers.set("x-content-type-options", "nosniff");
  return response;
}
