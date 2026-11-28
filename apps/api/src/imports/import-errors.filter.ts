import { type ArgumentsHost, Catch, type ExceptionFilter, HttpStatus } from '@nestjs/common';
import { type Response } from 'express';
import { UploadTooLargeError } from '../storage/file-storage';
import { EmptyUploadError, EventPublishError, ImportNotFoundError } from './import';
import { ReportNotReadyError } from './reports/import-report';

const STATUS_BY_ERROR = new Map<new (...args: never[]) => Error, HttpStatus>([
  [EmptyUploadError, HttpStatus.BAD_REQUEST],
  [ImportNotFoundError, HttpStatus.NOT_FOUND],
  [UploadTooLargeError, HttpStatus.PAYLOAD_TOO_LARGE],
  [EventPublishError, HttpStatus.SERVICE_UNAVAILABLE],
  [ReportNotReadyError, HttpStatus.CONFLICT],
]);

/** Traduz erros de aplicação em respostas HTTP, mantendo o serviço livre de detalhes HTTP. */
@Catch(
  EmptyUploadError,
  ImportNotFoundError,
  UploadTooLargeError,
  EventPublishError,
  ReportNotReadyError,
)
export class ImportErrorsFilter implements ExceptionFilter {
  catch(error: Error, host: ArgumentsHost): void {
    const statusCode = STATUS_BY_ERROR.get(error.constructor as new () => Error) ?? 500;
    host
      .switchToHttp()
      .getResponse<Response>()
      .status(statusCode)
      .json({ statusCode, error: error.name, message: error.message });
  }
}
