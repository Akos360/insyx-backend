import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

export class GoogleAuthDto {
  @IsString()
  @MaxLength(4000)
  idToken: string;

  // Only required when this login would create a new account.
  @IsOptional()
  @IsBoolean()
  acceptTerms?: boolean;
}
