export abstract class Clock {
  /** Data de hoje (YYYY-MM-DD) no fuso de Brasília, onde a PTAX é publicada. */
  abstract today(): string;
}
