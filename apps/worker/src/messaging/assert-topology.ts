import { connect } from 'amqplib';
import { allQueues, type ImportQueueTopology } from './import-queue-topology';

/**
 * Declara as filas na subida do worker, antes de começar a consumir. A declaração é
 * idempotente: rodar de novo com os mesmos argumentos não muda nada.
 */
export async function assertTopology(url: string, topology: ImportQueueTopology): Promise<void> {
  const connection = await connect(url);
  try {
    const channel = await connection.createChannel();
    for (const queue of allQueues(topology)) {
      await channel.assertQueue(queue.name, queue.options);
    }
    await channel.close();
  } finally {
    await connection.close();
  }
}
