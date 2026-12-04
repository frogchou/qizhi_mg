'use strict';

const permissionProfile = 'middleground-task';
const disabledFeatures = ['apps','plugins','remote_plugin','hooks','skill_mcp_dependency_install','memories','multi_agent'];

function taskConfig(allowImage, search, networkMode, model) {
  if (typeof allowImage !== 'boolean' || !['live','cached','disabled'].includes(search) ||
      !['proxy','direct'].includes(networkMode) || (model != null && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(model)))
    throw new Error('Invalid Codex task profile settings');
  const fs = ['":minimal"="read"', '"/work"="write"', '"/work/inputs"="read"', '"/work/.agents"="read"',
    '"/private/skills/.system"="read"', '"/opt/codex"="read"', '"/usr/local/bin/node"="read"', '"/tmp"="write"'];
  if (networkMode === 'direct') fs.push('"/etc/passwd"="read"');
  fs.push(allowImage ? '"/private/generated_images"="read"' : '"/private/skills/.system/imagegen"="deny"');
  const config = ['default_permissions="'+permissionProfile+'"','permissions.'+permissionProfile+'.filesystem={'+fs.join(',')+'}',
    'features.network_proxy='+String(networkMode==='proxy'),
    'permissions.'+permissionProfile+'.network='+(networkMode==='proxy'
      ? '{enabled=true,mode="full",domains={"*"="allow"},allow_local_binding=false,allow_upstream_proxy=false}' : '{enabled=true}'),
    'approval_policy="never"','cli_auth_credentials_store="ephemeral"',
    'web_search='+JSON.stringify(search),'project_doc_max_bytes=0','notify=[]','skills.include_instructions=true',
    ...disabledFeatures.map(f => 'features.'+f+'=false')];
  if (!allowImage) config.push('features.image_generation=false',
    'skills.config=[{path="/private/skills/.system/imagegen/SKILL.md",enabled=false}]');
  if (model) config.push('model='+JSON.stringify(model));
  return config;
}
module.exports = {permissionProfile, disabledFeatures, taskConfig};

// The system service enters its isolated root, drops privileges and then runs this fixed program.
// Accept only model, search and image choices. The peer cannot supply CLI flags, paths or unit properties.
if (require.main === module) {
  const fs = require('node:fs');
  const header = Buffer.alloc(512);
  let size = 0;
  while (size < header.length && fs.readSync(0,header,size,1) === 1 && header[size++] !== 10) {}
  if (!size || header[size-1] !== 10) process.exit(2);
  const {allowImage,search,model} = JSON.parse(header.subarray(0,size-1).toString());
  if (model != null && typeof model !== 'string') process.exit(2);
  const config = taskConfig(allowImage, search, 'proxy', model);
  const codex = '/opt/codex/bin/codex';
  process.execve(codex, [codex,...config.flatMap(value => ['-c',value]),'app-server'], {
    HOME:'/home/task',CODEX_HOME:'/private',SHELL:'/bin/bash',LANG:'C.UTF-8',TMPDIR:'/tmp',
    PATH:'/usr/bin:/opt/codex/bin:/opt/codex/codex-path:/opt/codex/codex-resources:/usr/local/bin:/bin',
  });
}
