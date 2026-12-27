export class MultiplayerError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'MultiplayerError';
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      details: this.details,
    };
  }
}
