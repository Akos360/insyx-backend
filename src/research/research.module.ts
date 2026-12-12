import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module';
import { WorksModule } from '../works/works.module';
import { Research, ResearchItem, ResearchShare } from './research.entity';
import { UsersModule } from '../users/users.module';
import { ResearchController } from './research.controller';
import { ResearchService } from './research.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([Research, ResearchItem, ResearchShare]),
    AuthModule,
    WorksModule,
    UsersModule,
  ],
  controllers: [ResearchController],
  providers: [ResearchService],
})
export class ResearchModule {}
