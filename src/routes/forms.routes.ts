import { FastifyInstance } from 'fastify';
import { contactFormHandler, careersFormHandler, demoFormHandler } from '../controllers/forms.controller.js';

export async function formsRoutes(fastify: FastifyInstance) {
  // multipart bodies are read as a raw Buffer only inside this plugin (careers CV upload, max ~7 MB)
  fastify.addContentTypeParser('multipart/form-data', { parseAs: 'buffer', bodyLimit: 7 * 1024 * 1024 }, (req: any, body: any, done: any) => {
    done(null, body);
  });

  fastify.post('/contact', { bodyLimit: 64 * 1024 }, contactFormHandler);
  fastify.post('/careers', { bodyLimit: 7 * 1024 * 1024 }, careersFormHandler);
  fastify.post('/demo', { bodyLimit: 16 * 1024 }, demoFormHandler);
}
