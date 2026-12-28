import { NativeSkillSchema, type NativeSkill } from '@z/shared';
import { z } from 'zod';

const localPath = /\\|(?<![a-z])[a-z]:\/|(?:^|[^\p{L}\p{N}./])(?:~\/|\/[^/\s]+\/[^/\s])/iu;

const metadata = NativeSkillSchema.extend({
  command: NativeSkillSchema.shape.command.regex(/^[\p{L}\p{N}_:.-]+$/u),
  description: z.string().default('').transform(text =>
    localPath.test(text) ? '' : text.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '')),
});

export function nativeSkillMetadata(input: unknown): NativeSkill | undefined {
  const skill = metadata.safeParse(input).data;
  if (!skill || /[\\/\p{Cc}]/u.test(skill.name + (skill.plugin ?? ''))) return;
  return skill;
}
