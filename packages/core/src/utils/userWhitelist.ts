import { isGithubUserWhitelisted as isWhitelisted } from '@propr/shared';
import { getUserWhitelist } from '../daemon/configLoader.js';

export const getGithubUserWhitelist = getUserWhitelist;

export function isGithubUserWhitelisted(login: string | undefined | null): boolean {
    return isWhitelisted(login, getUserWhitelist());
}
