import { Inject, Injectable } from "@nestjs/common";
import { SELF_UPDATER, type SelfUpdater } from "../domain/self-updater";

@Injectable()
export class StartSelfUpdateUseCase {
  constructor(@Inject(SELF_UPDATER) private readonly updater: SelfUpdater) {}

  async execute(targetSha?: string) {
    return this.updater.start(targetSha);
  }
}
