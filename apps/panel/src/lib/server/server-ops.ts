import { brokerOps } from './broker';
import { mailEnabled, mailToReopen, mailToShut, reopenMail, shutMail } from './mail-suspension';
import type { ServerOps } from './service-state';

/** What suspending and resuming a service changes: the website through the root broker, the mailboxes' logins in Mailcow. */
export const serverOps: ServerOps = { ...brokerOps, mailEnabled, mailToShut, mailToReopen, shutMail, reopenMail };
