import type { Request, Response } from 'express';
import { db, getDotWakeSettings, saveDotWakeSettings } from '@propr/core';

export function createDotWakeEmailRoutes({
  load = () => getDotWakeSettings(db),
  save = (input: unknown) => saveDotWakeSettings(db, input),
} = {}) {
  return {
    getDotWakeEmail: async (_req: Request, res: Response): Promise<void> => {
      res.set('Cache-Control', 'no-store');
      try {
        res.json(await load());
      } catch {
        res.status(500).json({ code: 'DOT_WAKE_EMAIL_UNAVAILABLE', message: 'Dot settings could not be loaded.' });
      }
    },
    putDotWakeEmail: async (req: Request, res: Response): Promise<void> => {
      res.set('Cache-Control', 'no-store');
      try {
        await save(req.body);
        res.status(204).end();
      } catch (error) {
        if (error instanceof TypeError) {
          res.status(400).json({ code: 'INVALID_DOT_WAKE_EMAIL', message: req.body && typeof req.body === 'object' && 'repository' in req.body
            ? 'Could not save this route. Refresh the connected Dots and repository selection, then try again.'
            : 'Check the connection and recipient. Enabling email wake-up also requires a configured SMTP relay.' });
          return;
        }
        // SMTP credentials and email addresses do not belong in responses or logs.
        res.status(500).json({ code: 'DOT_WAKE_EMAIL_UNAVAILABLE', message: 'Dot settings could not be saved.' });
      }
    },
  };
}
