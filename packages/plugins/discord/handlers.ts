import { definePluginHandler, type PluginEventInput, type PluginWebhookInput } from '@propr/shared';
import { type ChatDeliveryResult } from '../_shared/chatDelivery.js';
import { handleDiscordCommand, notifyDiscord } from './commands.js';

/**
 * Discord: each subscribed event the settings select is posted as an embed
 * to the default webhook URL, or to the one Repository destinations names
 * for its repository. Verified interactions use a different handler.
 */
export const notify = definePluginHandler<PluginEventInput, ChatDeliveryResult>(notifyDiscord);
export const onDiscordCommand = definePluginHandler<PluginWebhookInput, {outcome:string}>(handleDiscordCommand);
