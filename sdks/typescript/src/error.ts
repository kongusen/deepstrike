/** A host-side SDK failure. Use code for control flow and message for diagnostics. */
export class DeepStrikeError extends Error {
  constructor(readonly code: string, message = code, options?: ErrorOptions) {
    super(message, options);
    this.name = "DeepStrikeError";
  }
}
