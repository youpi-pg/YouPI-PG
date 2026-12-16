$env:JAVA_HOME = "$env:LOCALAPPDATA\Programs\Microsoft\jdk-17.0.10.7-hotspot"
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
Set-Location "$PSScriptRoot\..\apps\android-observer-app"
& "$PSScriptRoot\..\.tools\gradle-8.5\bin\gradle.bat" assembleDebug --no-daemon
Get-ChildItem -Recurse -Filter *.apk app\build\outputs | Select-Object FullName, Length
