import { ConfigService } from '@nestjs/config';
import { MailerService } from './mailer.service';

const sendMail = jest.fn();
jest.mock('nodemailer', () => ({ createTransport: jest.fn(() => ({ sendMail })) }));

function mailer(env: Record<string, string>) {
  return new MailerService(new ConfigService(env));
}

describe('MailerService', () => {
  beforeEach(() => sendMail.mockReset());

  it('only logs the link when no SMTP host is set', async () => {
    await mailer({}).sendPasswordResetEmail('a@b.com', 'http://x/reset?token=t');
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('sends the reset link over SMTP when configured', async () => {
    sendMail.mockResolvedValue({});
    await mailer({
      SMTP_HOST: 'smtp.example.com',
      SMTP_USER: 'u@example.com',
      MAIL_FROM: 'Insyx <u@example.com>',
    }).sendPasswordResetEmail('a@b.com', 'http://x/reset?token=t');
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: 'Insyx <u@example.com>',
        to: 'a@b.com',
        text: expect.stringContaining('http://x/reset?token=t'),
      }),
    );
  });

  it('does not throw when sending fails (would reveal which emails have accounts)', async () => {
    sendMail.mockRejectedValue(new Error('auth failed'));
    await expect(
      mailer({ SMTP_HOST: 'smtp.example.com' }).sendPasswordResetEmail('a@b.com', 'u'),
    ).resolves.toBeUndefined();
  });
});
