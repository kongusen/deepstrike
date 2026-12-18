"""Machine-readable host errors. Tool and provider failures retain their specific classes."""


class DeepStrikeError(RuntimeError):
    """Use code for control flow and the message for diagnostics."""

    code = "sdk_error"

    def __init__(self, message: str, *, code: str | None = None) -> None:
        super().__init__(message)
        if code is not None:
            self.code = code


class InvalidInput(DeepStrikeError, ValueError):
    """Host configuration or input that must be corrected before retrying."""
