const dotenv = require('dotenv');
const path = require('path');
const Joi = require('joi');

dotenv.config({ path: path.join(__dirname, '../../.env') });

const envVarsSchema = Joi.object()
  .keys({
    PORT: Joi.number().default(3000),
    NODE_ENV: Joi.string().required().description('Application environment: production, development, or test'),
    PUBLIC_APP_URL: Joi.string().required().description('Public URL of the application accessible by users'),
    PUBLIC_BACKEND_URL: Joi.string().required().description('Public URL of the backend accessible'),
    DATABASE_URL: Joi.string().required().description('Database url'),
    ENCRYPTION_KEY: Joi.string().required().description('Encryption key'),
    JWT_SECRET: Joi.string().required().description('JWT secret key for signing and verifying JSON Web Tokens'),
    JWT_ACCESS_EXPIRATION_MINUTES: Joi.number().default(30).description('minutes after which access tokens expire'),
    JWT_REFRESH_EXPIRATION_DAYS: Joi.number().default(30).description('days after which refresh tokens expire'),
    AWS_ACCESS_KEY: Joi.string().required().description('AWS access key ID for authentication'),
    AWS_SECRET_KEY: Joi.string().required().description('AWS secret access key for authentication'),
    AWS_BUCKET_REGION: Joi.string().required().description('AWS region where the S3 bucket is located'),
    AWS_BUCKET_NAME: Joi.string().required().description('AWS name where the S3 bucket'),
    JWT_RESET_PASSWORD_EXPIRATION_MINUTES: Joi.number()
      .default(10)
      .description('minutes after which reset password token expires'),
    JWT_VERIFY_EMAIL_EXPIRATION_MINUTES: Joi.number()
      .default(10)
      .description('minutes after which verify email token expires'),
  })
  .unknown();

const { value: envVars, error } = envVarsSchema.prefs({ errors: { label: 'key' } }).validate(process.env);

if (error) {
  throw new Error(`Config validation error: ${error.message}`);
}

module.exports = {
  port: envVars.PORT,
  env: envVars.NODE_ENV,
  publicAppUrl: envVars.PUBLIC_APP_URL,
  publicBackendUrl: envVars.PUBLIC_BACKEND_URL,
  encryptionKey: envVars.ENCRYPTION_KEY,
  awsAccessKey: envVars.AWS_ACCESS_KEY,
  awsSecretKey: envVars.AWS_SECRET_KEY,
  awsBucketRegion: envVars.AWS_BUCKET_REGION,
  awsBucketName: envVars.AWS_BUCKET_NAME,
  postgres: {
    url: envVars.DATABASE_URL,
    options: {
      useCreateIndex: true,
      useNewUrlParser: true,
      useUnifiedTopology: true,
    },
  },
  jwt: {
    secret: envVars.JWT_SECRET,
    accessExpirationMinutes: envVars.JWT_ACCESS_EXPIRATION_MINUTES,
    refreshExpirationDays: envVars.JWT_REFRESH_EXPIRATION_DAYS,
    resetPasswordExpirationMinutes: envVars.JWT_RESET_PASSWORD_EXPIRATION_MINUTES,
    verifyEmailExpirationMinutes: envVars.JWT_VERIFY_EMAIL_EXPIRATION_MINUTES,
  },
};
