export class ExtensionError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/** Why a package server cannot be used by a run. The run proceeds without it. */
export class ExtensionPackageError extends Error {
  constructor(readonly reason: 'package_unavailable' | 'package_integrity_mismatch', message: string) { super(message); }
}
