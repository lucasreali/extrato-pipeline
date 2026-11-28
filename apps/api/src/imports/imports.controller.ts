import {
  BadRequestException,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UnsupportedMediaTypeException,
  UseFilters,
} from '@nestjs/common';
import { type Request } from 'express';
import { z } from 'zod';
import { type Import, type ImportErrorsPage } from './import';
import { ImportErrorsFilter } from './import-errors.filter';
import { ImportsService } from './imports.service';

const errorsQuerySchema = z.object({
  cursor: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(1_000).default(100),
});

@Controller('imports')
@UseFilters(ImportErrorsFilter)
export class ImportsController {
  constructor(private readonly importsService: ImportsService) {}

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
}
