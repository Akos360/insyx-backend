import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createTransport, type Transporter } from 'nodemailer';

/**
 * Sends account emails over SMTP (e.g. Gmail with an app password, see .env.example).
 * Without SMTP_HOST it falls back to logging the link, so local development needs no mail account.
 */
@Injectable()
export class MailerService {
  private readonly logger = new Logger(MailerService.name);
  private readonly transport: Transporter | null;
  private readonly from: string;

  constructor(config: ConfigService) {
    const host = config.get<string>('SMTP_HOST');
    const port = Number(config.get<string>('SMTP_PORT', '465'));
    this.from = config.get<string>('MAIL_FROM') || config.get<string>('SMTP_USER', '');
    this.transport = host
      ? createTransport({
          host,
          port,
          secure: port === 465, // 465 = TLS from the start; 587 upgrades with STARTTLS
          auth: { user: config.get<string>('SMTP_USER'), pass: config.get<string>('SMTP_PASS') },
        })
      : null;
  }

  sendPasswordResetEmail(to: string, resetUrl: string): Promise<void> {
    return this.send(
      to,
      'Reset your Insyx password',
      `Someone asked to reset the password of your Insyx account.\n\n` +
        `Open this link to choose a new password (valid for 30 minutes, single use):\n${resetUrl}\n\n` +
        `If it wasn't you, ignore this email; your password stays the same.`,
      resetUrl,
    );
  }

  sendVerificationEmail(to: string, verifyUrl: string): Promise<void> {
    return this.send(
      to,
      'Confirm your Insyx email',
      `Confirm that this address belongs to your Insyx account by opening this link ` +
        `(valid for 24 hours, single use):\n${verifyUrl}\n\n` +
        `If you didn't create an Insyx account, ignore this email.`,
      verifyUrl,
    );
  }

  private async send(to: string, subject: string, text: string, link: string): Promise<void> {
    if (!this.transport) {
      this.logger.warn(
        `No SMTP configured (SMTP_HOST empty). "${subject}" link for ${to}: ${link}`,
      );
      return;
    }
    try {
      await this.transport.sendMail({ from: this.from, to, subject, text });
      this.logger.log(`"${subject}" sent to ${to}`);
    } catch (err) {
      // Not rethrown: an error only for registered addresses would reveal which emails have accounts.
      this.logger.error(`"${subject}" to ${to} failed: ${(err as Error).message}`);
    }
  }
}
