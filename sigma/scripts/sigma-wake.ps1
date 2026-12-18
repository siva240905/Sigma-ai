param([switch]$TestAudio)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$culture = [Globalization.CultureInfo]::GetCultureInfo('en-US')
$engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new($culture)
$spec = Get-Content -Raw (Join-Path $PSScriptRoot 'sigma-wake.json') | ConvertFrom-Json

$phrases = [Collections.Generic.List[string]]::new()
foreach ($prefix in $spec.wake) {
  $phrases.Add($prefix)
  foreach ($cmd in $spec.commands) {
    $phrases.Add("$prefix $cmd")
  }
}

$grammar = [System.Speech.Recognition.GrammarBuilder]::new()
$grammar.Culture = $culture
$grammar.Append([System.Speech.Recognition.Choices]::new($phrases.ToArray()))
$engine.LoadGrammar([System.Speech.Recognition.Grammar]::new($grammar))

try {
  if ($TestAudio) {
    Add-Type -AssemblyName System.Speech
    $voice = [System.Speech.Synthesis.SpeechSynthesizer]::new()
    foreach ($text in 'hey sigma', 'hey sigma open notepad', 'sigma come front') {
      $stream = [IO.MemoryStream]::new()
      $voice.SetOutputToWaveStream($stream)
      $voice.Speak($text)
      $voice.SetOutputToNull()
      $stream.Position = 0
      $engine.SetInputToWaveStream($stream)
      $r = $engine.Recognize()
      Write-Output "$text => $($r.Text) $($r.Confidence)"
      $engine.SetInputToNull()
      $stream.Dispose()
    }
    $voice.Dispose()
    exit 0
  }

  $engine.SetInputToDefaultAudioDevice()
  [Console]::WriteLine('READY')
  while ($true) {
    $r = $engine.Recognize([TimeSpan]::FromSeconds(5))
    if ($null -ne $r -and $r.Confidence -ge 0.74) {
      [Console]::WriteLine('HEARD ' + $r.Text)
    }
  }
} finally {
  $engine.Dispose()
}
