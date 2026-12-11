import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { ActivityAction, ActivitySnapshot } from '@tiger-database-studio/contracts';

import { ConnectionContextService } from './connection-context.service';
import { isReadOnlyConnection } from './read-only';
import { errorText } from './transaction-sessions.service';

/** Activity Monitor: lists sessions; cancels queries and terminates sessions. */
@Injectable()
export class ActivityService {
  private readonly logger = new Logger(ActivityService.name);

  constructor(private readonly contextService: ConnectionContextService) {}

  async list(connectionId: string): Promise<ActivitySnapshot> {
    const { connection, password, driver } = await this.contextService.resolve(connectionId);
    if (!driver.getActivity) {
      throw new BadRequestException(`Activity Monitor is not available for ${connection.type} connections.`);
    }
    try {
      return await driver.getActivity(connection, password);
    } catch (error) {
      throw new BadRequestException(errorText(error));
    }
  }

  async act(connectionId: string, sessionId: string, action: ActivityAction): Promise<void> {
    const { connection, password, driver } = await this.contextService.resolve(connectionId);
    if (!driver.activityAction) {
      throw new BadRequestException(`Activity Monitor is not available for ${connection.type} connections.`);
    }
    if (isReadOnlyConnection(connection)) {
      throw new ForbiddenException(
        'This connection is read-only: cancelling queries and ending sessions are turned off. ' +
          'Turn off "Read-only connection" in the connection settings to allow them.',
      );
    }

    const what = action === 'cancel' ? 'Cancel query of' : 'Terminate';
    try {
      await driver.activityAction(connection, password, sessionId, action);
      this.logger.log(`${what} session ${sessionId}. Connection: ${connection.name}`);
    } catch (error) {
      this.logger.warn(`${what} session ${sessionId} failed. Connection: ${connection.name}: ${errorText(error)}`);
      throw new BadRequestException(errorText(error));
    }
  }
}
