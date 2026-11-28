import { Injectable } from '@nestjs/common';
import { Clock } from '../ports/clock';

// en-CA formata como YYYY-MM-DD.
const BRASILIA_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' });

@Injectable()
export class SystemClock extends Clock {
  today(): string {
    return BRASILIA_DATE.format(new Date());
  }
}
