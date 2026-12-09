$ErrorActionPreference='Stop'
$roots=@('GtuPlsqlIntegration20261208','GtuPlsqlIntegration20261209','GtuPlsqlIntegration20261209PC04','GtuPlsqlIntegration20261209PC04v2')|ForEach-Object {Join-Path $env:TEMP $_}
foreach($p in @(Get-CimInstance Win32_Process -Filter "Name='plsqldev.exe'")){
 if($p.CommandLine -and @($roots|Where-Object {$p.CommandLine.IndexOf($_,[StringComparison]::OrdinalIgnoreCase) -ge 0}).Count){Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue}
}
$scheduler=New-Object -ComObject 'Schedule.Service';$scheduler.Connect();$folder=$scheduler.GetFolder('\')
foreach($name in @('GtuPlsqlIntegrationProbeDec09','GtuPlsqlIntegrationProbeDec09v2','GtuPlsqlIntegrationProbeDec09v3')){try{$task=$folder.GetTask($name);$task.Stop(0);$folder.DeleteTask($name,0)}catch{}}
$old=Join-Path $env:TEMP 'GtuPlsqlIntegration20261208'
foreach($name in @('PLSQL Developer','PLSQL Developer 14')){
 $backup=Join-Path $old ($name+'-CANames.backup.sql')
 $actual=Join-Path (Join-Path $env:APPDATA $name) 'CANames.sql'
 if(Test-Path $backup){
  if((Get-Content $backup -Raw) -notmatch 'Single-session integration probe'){Copy-Item $backup $actual -Force}
  elseif((Test-Path $actual) -and (Get-Content $actual -Raw) -match 'Single-session integration probe'){Remove-Item $actual -Force}
 }
}
foreach($root in $roots){
 if(Test-Path $root){Remove-Item -LiteralPath $root -Recurse -Force}
 if(Test-Path $root){throw ('Temporary directory remains: '+$root)}
}
$setup=Join-Path $env:ProgramFiles 'Room310 Classroom Tools\Setup'
New-Item -ItemType Directory -Force $setup|Out-Null
@{finished=(Get-Date -Format s);removed=$roots}|ConvertTo-Json|Set-Content (Join-Path $setup 'gturackle-probe-cleanup-20261209.json')
