import { BadRequestException } from '@nestjs/common';
import Ajv from 'ajv';
import Ajv2019 from 'ajv/dist/2019.js';
import Ajv2020 from 'ajv/dist/2020.js';

/** Use the installed declaration as written, without coerced arguments, injected defaults or remote schema loading. */
export function validateToolData(schema:Record<string,unknown>, value:unknown, label:string) {
  const options={strict:false,allErrors:false,validateFormats:false,addUsedSchema:false};
  const dialect=String(schema.$schema ?? '');
  const validator=dialect.includes('2020-12') ? new Ajv2020(options) : dialect.includes('2019-09') ? new Ajv2019(options) : new Ajv(options);
  let valid:boolean;
  try {
    const check=validator.compile(schema);
    if ('$async' in check) throw new Error();
    valid=Boolean(check(value));
  } catch { throw new BadRequestException('已安装 MCP 工具的 Schema 无法验证。'); }
  if (!valid) throw new BadRequestException('MCP '+label+'不符合登记版本的 Schema。');
}
