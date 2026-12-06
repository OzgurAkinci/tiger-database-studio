import { Controller, Get } from '@nestjs/common';

import { ConnectionLifecycleService } from './connection-lifecycle.service';

@Controller('system')
export class SystemConnectionsController {
  constructor(private readonly lifecycle: ConnectionLifecycleService) {}

  /** Connections with an open pool (shown as connected in the explorer). */
  @Get('connections')
  status() {
    return this.lifecycle.status();
  }
}
