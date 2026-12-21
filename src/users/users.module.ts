import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Research } from '../research/research.entity';
import { AccountRetentionService } from './account-retention.service';
import { User } from './user.entity';
import { UsersService } from './users.service';

@Module({
  imports: [TypeOrmModule.forFeature([User, Research])],
  providers: [UsersService, AccountRetentionService],
  exports: [UsersService],
})
export class UsersModule {}
