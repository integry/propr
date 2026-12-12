import { FLY_INTERNAL_MACHINES_API_ORIGIN, MachinesClient } from '@propr/core/fly-machines';
import type { FlyMachineUpdateClient } from '@propr/shared';

/**
 * The Machines API calls of an update, a rollback and the rollback guard
 * (#4118), through the agent runtime's {@link MachinesClient}: Fly error
 * details are redacted by `flyErrorDetail`, and the token is never part of a
 * message. Imported from `@propr/core/fly-machines`, which loads none of the
 * rest of `@propr/core`, so the guard and the restore-only boot can use it.
 */

/** A Machines API client for `app` from inside its Machine (`http://_api.internal:4280`). */
export function flyMachines(app: string, token: string, baseUrl: string = FLY_INTERNAL_MACHINES_API_ORIGIN): MachinesClient {
  return new MachinesClient({ app, token, baseUrl });
}

/** {@link FlyMachineUpdateClient} for one Machine, over an existing client. */
export function flyMachineUpdateClient(machines: MachinesClient, machineId: string): FlyMachineUpdateClient {
  return {
    getMachine: () => machines.getMachine(machineId),
    updateMachine: body => machines.updateMachine(machineId, body),
    startMachine: () => machines.startMachine(machineId),
  };
}

/** What a Machines API refusal of the token (HTTP 401/403) tells the user. */
export function flyTokenDeniedMessage(app: string, status: number): string {
  return `the Fly token does not cover app ${app} (HTTP ${status}); create one with \`fly tokens create deploy -a ${app}\``;
}
