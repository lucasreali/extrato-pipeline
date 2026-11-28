/**
 * Outra tentativa assumiu a importação (o token de fencing mudou). A tentativa atual
 * deve parar sem tocar no estado: quem tem o token novo é quem decide.
 */
export class ProcessingSupersededError extends Error {
  constructor(importId: string) {
    super(`Importação ${importId} foi assumida por outra tentativa`);
    this.name = 'ProcessingSupersededError';
  }
}
