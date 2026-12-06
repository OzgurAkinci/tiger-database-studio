
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { ActivityAction, ScriptEvent } from '@tukaka/contracts';
import type { Response } from 'express';

import { ActivityService } from './activity.service';
import { ConnectionTestService } from './connection-test.service';
import { ExecuteQueryDto } from './dto/execute-query.dto';
import { ExecuteScriptDto } from './dto/execute-script.dto';
import { ConnectionQueryService } from './connection-query.service';
import { DatabaseExplorerService } from './database-explorer.service';
import { TableDataDto } from './dto/table-data.dto';
import { TableDataService } from './table-data/table-data.service';
import { TableTransferService } from './table-data/table-transfer.service';
import { ExportPageDto, ImportRowsDto } from './dto/table-transfer.dto';
import {
  ApplyChangesDto,
  ExplainDto,
  RoutineDefinitionDto,
} from './dto/schema-objects.dto';
import { SchemaObjectsService } from './schema-objects.service';
import { ScriptRunnerService } from './script-runner.service';
import { TransactionSessionsService } from './transaction-sessions.service';

@Controller('connections')
export class ConnectionTestController {
  constructor(
    private readonly connectionTestService: ConnectionTestService,
    private readonly connectionQueryService: ConnectionQueryService,
    private readonly databaseExplorerService: DatabaseExplorerService,
    private readonly tableDataService: TableDataService,
    private readonly schemaObjects: SchemaObjectsService,
    private readonly sessions: TransactionSessionsService,
    private readonly scriptRunner: ScriptRunnerService,
    private readonly activity: ActivityService,
    private readonly transfer: TableTransferService,
  ) {}

  /** Activity Monitor: veritabanındaki oturumlar, sorgular ve kilit beklemeleri. */
  @Get(':id/activity')
  getActivity(@Param('id', ParseUUIDPipe) id: string) {
    return this.activity.list(id);
  }

  @Post(':id/activity/:sessionId/:action')
  activityAction(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('sessionId') sessionId: string,
    @Param('action') action: string,
  ) {
    if (action !== 'cancel' && action !== 'terminate') {
      throw new BadRequestException('Unknown action.');
    }
    if (sessionId.length > 100) throw new BadRequestException('Invalid session id.');
    return this.activity.act(id, sessionId, action as ActivityAction).then(() => ({ success: true }));
  }

  @Get(':id/transactions/:sessionId')
  transactionState(@Param('sessionId', ParseUUIDPipe) sessionId: string) {
    return this.sessions.state(sessionId);
  }

  @Post(':id/transactions/:sessionId/commit')
  commit(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
  ) {
    return this.sessions.commit(sessionId, id);
  }

  @Post(':id/transactions/:sessionId/rollback')
  rollback(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
  ) {
    return this.sessions.rollback(sessionId, id);
  }

  /** Oturumu kapatır (commit edilmemiş değişiklikler geri alınır). */
  @Delete(':id/transactions/:sessionId')
  endTransaction(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
  ) {
    return this.sessions.end(sessionId, id);
  }

  @Post(':id/test')
  testConnection(@Param('id', ParseUUIDPipe) id: string) {
    return this.connectionTestService.testConnection(id);
  }

  @Post(':id/query')
  executeQuery(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ExecuteQueryDto,
  ) {
    return this.connectionQueryService.executeQuery(id, dto);
  }

  /**
   * Betiği ifade ifade çalıştırır. Yanıt NDJSON akışıdır (her satır bir
   * ScriptEvent); istemci bağlantıyı keserse betik durdurulur.
   */
  @Post(':id/script')
  async executeScript(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ExecuteScriptDto,
    @Res() res: Response,
  ): Promise<void> {
    // Bağlantı / doğrulama hataları akış başlamadan normal yanıt olarak döner.
    const script = await this.scriptRunner.prepare(id, dto);

    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });

    res.status(200);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.flushHeaders();

    const emit = (event: ScriptEvent): Promise<void> | void => {
      if (res.destroyed || res.writableEnded) return;
      if (res.write(`${JSON.stringify(event)}\n`)) return;
      // Tampon doldu: istemci okuyana kadar bekle.
      return new Promise<void>((resolve) => {
        const done = () => {
          res.off('drain', done);
          res.off('close', done);
          resolve();
        };
        res.on('drain', done);
        res.on('close', done);
      });
    };

    try {
      await this.scriptRunner.run(script, emit, abort.signal);
    } finally {
      if (!res.writableEnded) res.end();
    }
  }

  @Get(':id/schemas')
  getSchemas(@Param('id', ParseUUIDPipe) id: string) {
    return this.databaseExplorerService.getSchemas(id);
  }

  @Get(':id/schemas/:schema/tables')
  getTables(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('schema') schema: string,
  ) {
    return this.databaseExplorerService.getTables(id, schema);
  }


  @Get(':id/schemas/:schema/tables/:table/columns')
  getColumns(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('schema') schema: string,
    @Param('table') table: string,
  ) {
    return this.databaseExplorerService.getColumns(
      id,
      schema,
      table,
    );
  }

  @Post(':id/schemas/:schema/tables/:table/data')
  getTableData(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('schema') schema: string,
    @Param('table') table: string,
    @Body() dto: TableDataDto,
  ) {
    return this.tableDataService.getRows(id, schema, table, dto);
  }

  @Get(':id/completion')
  getCompletion(@Param('id', ParseUUIDPipe) id: string) {
    return this.databaseExplorerService.getCompletion(id);
  }

  @Get(':id/schemas/:schema/tables/:table/relations')
  getTableRelations(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('schema') schema: string,
    @Param('table') table: string,
  ) {
    return this.schemaObjects.getTableRelations(id, schema, table);
  }

  @Get(':id/schemas/:schema/tables/:table/details')
  getTableDetails(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('schema') schema: string,
    @Param('table') table: string,
  ) {
    return this.schemaObjects.getTableDetails(id, schema, table);
  }

  @Post(':id/schemas/:schema/tables/:table/changes')
  applyChanges(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('schema') schema: string,
    @Param('table') table: string,
    @Body() dto: ApplyChangesDto,
  ) {
    return this.schemaObjects.applyChanges(id, schema, table, dto);
  }

  /** CSV / Excel içe aktarma: bir parça satırı tabloya ekler. */
  @Post(':id/schemas/:schema/tables/:table/import')
  importRows(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('schema') schema: string,
    @Param('table') table: string,
    @Body() dto: ImportRowsDto,
  ) {
    return this.transfer.importRows(id, schema, table, dto);
  }

  /** Büyük dışa aktarma: tablonun ya da sorgunun bir sayfası. */
  @Post(':id/export-page')
  exportPage(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ExportPageDto) {
    return this.transfer.exportPage(id, dto);
  }

  @Get(':id/schemas/:schema/routines')
  getRoutines(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('schema') schema: string,
  ) {
    return this.schemaObjects.getRoutines(id, schema);
  }

  @Get(':id/schemas/:schema/routines/:routineId/definition')
  getRoutineDefinition(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('schema') schema: string,
    @Param('routineId') routineId: string,
    @Query() query: RoutineDefinitionDto,
  ) {
    return this.schemaObjects.getRoutineDefinition(id, schema, routineId, query);
  }

  @Get(':id/schemas/:schema/snapshot')
  getSchemaSnapshot(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('schema') schema: string,
  ) {
    return this.schemaObjects.getSchemaSnapshot(id, schema);
  }

  @Get(':id/schemas/:schema/er')
  getErDiagram(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('schema') schema: string,
  ) {
    return this.schemaObjects.getErDiagram(id, schema);
  }

  @Post(':id/explain')
  explain(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ExplainDto) {
    return this.schemaObjects.explain(id, dto);
  }
}
