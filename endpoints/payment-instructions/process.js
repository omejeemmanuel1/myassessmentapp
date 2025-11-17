const { createHandler } = require('@app-core/server');
const parseInstruction = require('@app/services/payment-processor/parse-instruction');
const { appLogger } = require('@app-core/logger');

module.exports = createHandler({
  path: '/payment-instructions',
  method: 'post',
  middlewares: [],
  async handler(rc, helpers) {
    const payload = {
      accounts: rc.body.accounts,
      instruction: rc.body.instruction,
    };

    try {
      const response = await parseInstruction(payload);

      const httpStatus = (response.status === 'successful' || response.status === 'pending')
        ? helpers.http_statuses.HTTP_200_OK
        : helpers.http_statuses.HTTP_400_BAD_REQUEST;

      return {
        status: httpStatus,
        data: response,
      };
    } catch (error) {
      appLogger.errorX(error, 'payment-instructions-endpoint-error');
      // The error handling middleware will catch this and format it correctly
      throw error;
    }
  },
});