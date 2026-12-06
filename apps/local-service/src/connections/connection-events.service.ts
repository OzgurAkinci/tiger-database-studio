
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Subject } from 'rxjs';

/**
 * Emits events when a connection profile changes or is deleted.
 * Drivers listen to them to close their open pools.
 */
@Injectable()
export class ConnectionEventsService implements OnModuleDestroy {
  private readonly invalidatedSubject = new Subject<string>();

  readonly invalidated$ = this.invalidatedSubject.asObservable();

  invalidate(connectionId: string): void {
    this.invalidatedSubject.next(connectionId);
  }

  onModuleDestroy(): void {
    this.invalidatedSubject.complete();
  }
}
