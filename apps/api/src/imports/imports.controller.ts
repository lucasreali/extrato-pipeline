import {
  BadRequestException,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UnsupportedMediaTypeException,
  UseFilters,
} from '@nestjs/common';
import { type Request, type Response } from 'express';
import { z } from 'zod';
import { type Import, type ImportErrorsPage } from './import';
import { ImportErrorsFilter } from './import-errors.filter';
import { ImportsService } from './imports.service';
import { type ImportReport } from './reports/import-report';
import { ReportsService } from './reports/reports.service';

const errorsQuerySchema = z.object({
  cursor: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(1_000).default(100),
});

@Controller('imports')
@UseFilters(ImportErrorsFilter)
export class ImportsController {
  private readonly logger = new Logger(ImportsController.name);

  constructor(
    private readonly importsService: ImportsService,
    private readonly reportsService: ReportsService,
  ) {}

  /**
   * Upload como corpo bruto `text/csv` (sem multipart): o próprio request é o stream
   * que vai para o disco. Ex.: `curl -T extrato.csv -H 'Content-Type: text/csv' .../imports`
   */
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  async create(
    @Req() request: Request,
    @Headers('content-type') contentType: string | undefined,
    @Query('filename') filename: string | undefined,
  ): Promise<Import> {
    if (!contentType?.startsWith('text/csv')) {
      throw new UnsupportedMediaTypeException('Envie o arquivo com Content-Type: text/csv');
    }
    return this.importsService.createImport(request, filename?.slice(0, 255) ?? null);
  }

  @Get(':id')
  async findOne(@Param('id', new ParseUUIDPipe()) id: string): Promise<Import> {
    return this.importsService.getImport(id);
  }

  /** Relatório de erros por linha, paginado: `?limit=100&cursor=<nextCursor>`. */
  @Get(':id/errors')
  async findErrors(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: Record<string, unknown>,
  ): Promise<ImportErrorsPage> {
    const parsed = errorsQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException(z.prettifyError(parsed.error));
    }
    return this.importsService.listErrors(id, {
      afterId: parsed.data.cursor,
      limit: parsed.data.limit,
    });
  }

  /** Totais consolidados em reais, por mês, categoria e moeda. */
  @Get(':id/report')
  async report(@Param('id', new ParseUUIDPipe()) id: string): Promise<ImportReport> {
    return this.reportsService.getSummary(id);
  }

  /**
   * Relatório detalhado (mês × categoria × moeda) em CSV, direto do Postgres para o
   * cliente via `COPY ... TO STDOUT`: nada é montado em memória na api.
   */
  @Get(':id/report.csv')
  async reportCsv(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Res() response: Response,
  ): Promise<void> {
    await this.reportsService.ensureReady(id);

    response.status(200);
    response.setHeader('content-type', 'text/csv; charset=utf-8');
    response.setHeader('content-disposition', `attachment; filename="relatorio-${id}.csv"`);
    try {
      await this.reportsService.streamCsv(id, response);
    } catch (error) {
      // Os cabeçalhos já foram enviados: só resta interromper a resposta.
      this.logger.error(`Falha ao exportar o relatório ${id}: ${String(error)}`);
      response.destroy(error instanceof Error ? error : undefined);
    }
  }
}
