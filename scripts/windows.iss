; SPDX-License-Identifier: GPL-2.0-only
; Build only from the freshly staged Windows ZIP contents.
[Setup]
AppId=StashRat.Windows.x64
AppName=StashRat
AppPublisher=W2doingnothing
AppPublisherURL=https://github.com/W2doingnothing/StashRat
AppVersion={#AppVersion}
VersionInfoVersion={#AppVersion}.0
DefaultDirName={localappdata}\Programs\StashRat
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
WizardStyle=modern
DisableWelcomePage=no
DisableDirPage=no
AllowNoIcons=yes
DefaultGroupName=StashRat
SetupIconFile=..\app.ico
UninstallDisplayIcon={app}\StashRat.exe
OutputDir={#OutputRoot}
OutputBaseFilename=StashRat-{#AppVersion}-windows-x64-setup
Compression=lzma2
SolidCompression=yes
CloseApplications=yes
RestartApplications=no
UsePreviousTasks=no

[Languages]
Name: "en"; MessagesFile: "compiler:Default.isl"
Name: "zh"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[CustomMessages]
en.WebRuntime=WebView2 Runtime was not detected. Open the Microsoft download page? You can finish setup and install the runtime before starting StashRat.
zh.WebRuntime=未检测到 WebView2 运行时。现在打开微软官方下载页吗？也可以完成安装后再补装运行时。
en.Login=Launch StashRat when I sign in
zh.Login=登录 Windows 时自动启动 StashRat
en.Occupied=Choose an empty folder or the existing StashRat installation. Do not install over an extracted ZIP.
zh.Occupied=请选择空目录或原安装目录。请勿覆盖 ZIP 解压目录。

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"
Name: "login"; Description: "{cm:Login}"; Flags: unchecked; Check: NoStartupEntry

[Files]
Source: "{#Stage}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\StashRat"; Filename: "{app}\StashRat.exe"; WorkingDir: "{app}"; AppUserModelID: "StashRat.Desktop"
Name: "{userdesktop}\StashRat"; Filename: "{app}\StashRat.exe"; WorkingDir: "{app}"; Tasks: desktopicon; AppUserModelID: "StashRat.Desktop"

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "StashRat"; ValueData: """{app}\StashRat.exe"" --windows-login"; Tasks: login; Flags: createvalueifdoesntexist

[Run]
Filename: "{app}\StashRat.exe"; WorkingDir: "{app}"; Description: "{cm:LaunchProgram,StashRat}"; Flags: nowait postinstall skipifsilent; Check: HasWebView

[Code]
const
  RunKey = 'Software\Microsoft\Windows\CurrentVersion\Run';
  EdgeClient = 'Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

function NoStartupEntry: Boolean;
begin
  Result := not RegValueExists(HKCU, RunKey, 'StashRat');
end;

function HasWebView: Boolean;
var
  V: String;
begin
  Result := (RegQueryStringValue(HKLM32, EdgeClient, 'pv', V) and (V <> '') and (V <> '0.0.0.0'))
    or (RegQueryStringValue(HKCU, EdgeClient, 'pv', V) and (V <> '') and (V <> '0.0.0.0'));
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Dir: String;
  Found: TFindRec;
  Code: Integer;
begin
  Dir := AddBackslash(ExpandConstant('{app}'));
  if DirExists(Dir) and not (FileExists(Dir + 'build-info.json') and FileExists(Dir + 'unins000.exe'))
      and FindFirst(Dir + '*', Found) then begin
    try
      repeat
        if (Found.Name <> '.') and (Found.Name <> '..') then begin
          Result := CustomMessage('Occupied');
          exit;
        end;
      until not FindNext(Found);
    finally
      FindClose(Found);
    end;
  end;
  if not WizardSilent and not HasWebView then
    if MsgBox(CustomMessage('WebRuntime'), mbConfirmation, MB_YESNO) = IDYES then
      ShellExec('open', 'https://developer.microsoft.com/microsoft-edge/webview2/', '', '', SW_SHOWNORMAL, ewNoWait, Code);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Command, Exe: String;
begin
  if (CurUninstallStep = usPostUninstall) and RegQueryStringValue(HKCU, RunKey, 'StashRat', Command) then begin
    Exe := ExpandConstant('{app}\StashRat.exe');
    if (CompareText(Command, '"' + Exe + '" --windows-login') = 0) or
       (CompareText(Command, Exe + ' --windows-login') = 0) then
      RegDeleteValue(HKCU, RunKey, 'StashRat');
  end;
end;
