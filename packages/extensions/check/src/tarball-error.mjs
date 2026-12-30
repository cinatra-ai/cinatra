// The refusal of the tarball reader, apart from it: the run tells one by this class
// without loading the reader.

export class TarballError extends Error {
  constructor(code, message, path) {
    super(path === undefined ? message : `${message} (${JSON.stringify(path)})`);
    this.name = "TarballError";
    this.code = code;
  }
}
