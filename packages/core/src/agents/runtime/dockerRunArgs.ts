/**
 * The Docker renderer lives in `@propr/shared` so the `propr runner` process,
 * which cannot import core, renders runs exactly as the local Docker runtime does.
 */
export {
    dockerMountField,
    renderDockerEnvArgs,
    renderDockerMountArgs,
    renderDockerResourceArgs,
    renderDockerRunArgs,
} from '@propr/shared';
