/** Error whose message is safe to show to the client, answered with the given HTTP status. */
export class HttpError extends Error {
  constructor(
    message: string,
    readonly statusCode: number
  ) {
    super(message);
  }
}
