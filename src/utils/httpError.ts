/** Error whose message is safe to show to the client, answered with the given HTTP status. */
export class HttpError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    /** Lets the frontend tell apart errors it reacts to */
    readonly code?: string
  ) {
    super(message);
  }
}
