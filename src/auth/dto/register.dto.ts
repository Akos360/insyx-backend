import { Transform } from 'class-transformer';
import {
  Equals,
  IsEmail,
  IsEmpty,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

export class RegisterDto {
  @IsEmail()
  @MaxLength(200)
  email: string;

  @IsString()
  @MinLength(10)
  @MaxLength(200)
  password: string;

  // Blank after trimming counts as not given.
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() || undefined : value,
  )
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  // Exactly true: no implicit conversion, so "true" or 1 is rejected too.
  @Equals(true, { message: 'You must accept the terms of service and privacy policy' })
  acceptTerms: true;

  // Honeypot: hidden via CSS on the frontend, so any value here means a bot filled it.
  @IsOptional()
  @IsEmpty()
  website?: string;
}
