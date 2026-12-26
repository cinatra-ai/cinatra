// -----------------------------------------------------------------------------
// Typed errors for the Verdaccio loader and HTTP helpers.
//
// InstanceNamespaceNotConfiguredError is the typed signal that the instance has
// no package namespace yet; the registry roads recognise it by class or code.
//
// VerdaccioUnexpectedResponseError is thrown by createNpmUser when
// the live registry response shape diverges from the documented form.
// -----------------------------------------------------------------------------

export class InstanceNamespaceNotConfiguredError extends Error {
  readonly code = "INSTANCE_NAMESPACE_NOT_CONFIGURED" as const;

  constructor(message?: string) {
    super(
      message ??
        "Instance namespace is not configured. Run /setup/name to provision a registry identity.",
    );
    this.name = "InstanceNamespaceNotConfiguredError";
  }
}

/**
 * The registry settings of this instance give no usable configuration until an
 * operator changes them: a malformed value in the environment, or a stored
 * credential that cannot be decrypted (cinatra#6177). The typed code lets a
 * caller tell this from a failure that may pass, such as a database read.
 */
export class RegistrySettingsUnusableError extends Error {
  readonly code = "REGISTRY_SETTINGS_UNUSABLE" as const;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RegistrySettingsUnusableError";
  }
}

export class VerdaccioUnexpectedResponseError extends Error {
  readonly code = "VERDACCIO_UNEXPECTED_RESPONSE" as const;

  constructor(message: string) {
    super(message);
    this.name = "VerdaccioUnexpectedResponseError";
  }
}
