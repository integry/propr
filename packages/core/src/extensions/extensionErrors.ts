/**
 * Refusal for library and plugin administration, which needs an administrator role stored on
 * the instance. An administrator from PROPR_ADMIN_USERS has none until they store it, so the
 * message says where.
 */
export const DURABLE_ADMIN_REQUIRED = 'Current durable instance administrator access is required. '
  + 'If your administrator access comes from PROPR_ADMIN_USERS, store it first: Access > Store my administrator role.';

export class ExtensionError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/** Why a package server cannot be used by a run. The run proceeds without it. */
export class ExtensionPackageError extends Error {
  constructor(readonly reason: 'package_unavailable' | 'package_integrity_mismatch', message: string) { super(message); }
}
