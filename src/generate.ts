/**
 * ShortEngine OSS — Generate a YouTube Short from a topic
 * Free, open-source version. For the full 5-niche experience: https://revxljohn.gumroad.com/l/aibuce
 *
 * Usage: npx tsx src/generate.ts "Your Topic Here"
 */

import { execSync } from 'child_process';
import { writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const OUTPUT_DIR = join(process.cwd(), 'output');

interface WordTimestamp { word: string; start: number; end: number; }

// ── Script Generation (Ollama, $0) ──
async function generateScript(topic: string): Promise<string> {
  const res = await fetch('http://localhost:11434/api/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'llama3.1:8b',
      prompt: `Write a 28-second narration about: "${topic}". Start with a hook that stops scrolling. Build tension. End with a twist that makes viewers rewatch. 60-80 words. NO labels, just narration.`,
      stream: false,
      options: { temperature: 0.6, num_predict: 200 },
    }),
  });
  const data = await res.json() as any;
  return data.response.replace(/\*\*/g, '').split('\n').filter((l: string) => l.trim()).join(' ').trim();
}

// ── Voiceover (edge-tts, $0) ──
async function generateVoice(text: string, outPath: string): Promise<{ dur: number; words: WordTimestamp[] }> {
  const escaped = text.replace(/'/g, "'\\''");
  execSync(`python3 -m edge_tts --text '${escaped}' --voice "en-US-ChristopherNeural" --write-media "${outPath}"`, { timeout: 60000, stdio: 'pipe' });

  const dur = parseFloat(execSync(`ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${outPath}"`, { encoding: 'utf-8' }).trim());

  // Estimate word timestamps (edge-tts doesn't provide them natively)
  const wordList = text.split(/\s+/).filter(w => w.length > 0);
  const msPerWord = (dur * 1000) / wordList.length;
  const words: WordTimestamp[] = wordList.map((w, i) => ({
    word: w, start: (i * msPerWord) / 1000, end: ((i + 1) * msPerWord) / 1000,
  }));

  return { dur, words };
}

// ── Images (Pollinations.ai Flux, $0) ──
async function getImages(topic: string, count: number, dir: string): Promise<string[]> {
  const paths: string[] = [];
  const prompts = [
    `${topic}, dark cinematic atmosphere, volumetric lighting, ultra detailed, 8k`,
    `${topic}, dramatic shadows, moody, film grain, cinematic, 8k`,
    `${topic}, foggy atmosphere, dark color palette, detailed, cinematic lighting`,
  ];

  for (let i = 0; i < Math.min(count, prompts.length); i++) {
    const encoded = encodeURIComponent(prompts[i]);
    const p = join(dir, `img-${i}.jpg`);
    try {
      execSync(`curl -sL "https://image.pollinations.ai/prompt/${encoded}?width=576&height=1024&nologo=true&model=flux" -o "${p}"`, { timeout: 30000 });
      const size = parseInt(execSync(`stat -f%z "${p}"`, { encoding: 'utf-8' }).trim());
      if (size > 5000) paths.push(p);
    } catch {}
  }
  return paths;
}

// ── Build Video (FFmpeg, $0) ──
async function buildVideo(dir: string, images: string[], audioPath: string, words: WordTimestamp[], dur: number): Promise<string> {
  const holdTime = dur / images.length;

  // Ken Burns each image
  for (let i = 0; i < images.length; i++) {
    const frames = Math.ceil(holdTime * 30);
    execSync(`${FFMPEG} -y -loop 1 -i "${images[i]}" -vf "scale=8000:-1,zoompan=z='zoom+0.0005':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=1080x1920:fps=30,eq=saturation=0.35:contrast=1.5:brightness=-0.15" -t ${holdTime} -c:v libx264 -preset fast -pix_fmt yuv420p "${dir}/seg-${i}.mp4"`, { stdio: 'pipe', timeout: 60000 });
  }

  // Concat
  const concatList = images.map((_, i) => `file '${dir}/seg-${i}.mp4'`).join('\n');
  writeFileSync(join(dir, 'concat.txt'), concatList);
  execSync(`${FFMPEG} -y -f concat -safe 0 -i "${dir}/concat.txt" -c copy "${dir}/bg.mp4"`, { stdio: 'pipe' });

  // Generate SRT subtitles
  const CHUNK = 4;
  let srt = '';
  let idx = 1;
  for (let i = 0; i < words.length; i += CHUNK) {
    const chunk = words.slice(i, i + CHUNK);
    const start = chunk[0].start;
    const end = chunk[chunk.length - 1].end;
    const text = chunk.map(w => w.word).join(' ');
    const fmt = (s: number) => {
      const h = Math.floor(s / 3600).toString().padStart(2, '0');
      const m = Math.floor((s % 3600) / 60).toString().padStart(2, '0');
      const sec = (s % 60).toFixed(3).padStart(6, '0').replace('.', ',');
      return `${h}:${m}:${sec}`;
    };
    srt += `${idx}\n${fmt(start)} --> ${fmt(end)}\n${text}\n\n`;
    idx++;
  }
  writeFileSync(join(dir, 'subs.srt'), srt);

  // Final render
  const finalPath = join(dir, 'final.mp4');
  execSync(`${FFMPEG} -y -i "${dir}/bg.mp4" -i "${audioPath}" -map 0:v -map 1:a -vf "subtitles=${dir}/subs.srt:force_style='Fontsize=22,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2,Shadow=1,Alignment=2,MarginV=120,Bold=1'" -c:v libx264 -preset fast -crf 22 -c:a aac -b:a 192k -shortest -pix_fmt yuv420p "${finalPath}"`, { stdio: 'pipe', timeout: 180000 });

  return finalPath;
}

// ── Main ──
async function main() {
  const topic = process.argv[2];
  if (!topic) { console.error('Usage: npx tsx src/generate.ts "Your Topic"'); process.exit(1); }

  const slug = topic.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 50);
  const dir = join(OUTPUT_DIR, slug);
  mkdirSync(dir, { recursive: true });

  console.log(`\nShortEngine OSS: "${topic}"\n`);

  process.stdout.write('1/4 Script... ');
  const script = await generateScript(topic);
  console.log(`${script.split(/\s+/).length} words`);
  writeFileSync(join(dir, 'script.txt'), script);

  process.stdout.write('2/4 Voice... ');
  const { dur, words } = await generateVoice(script, join(dir, 'voice.mp3'));
  console.log(`${dur.toFixed(1)}s`);

  process.stdout.write('3/4 Images... ');
  const images = await getImages(topic, 3, dir);
  console.log(`${images.length} generated`);

  if (images.length === 0) { console.error('No images generated. Check your internet connection.'); process.exit(1); }

  process.stdout.write('4/4 Render... ');
  const videoPath = await buildVideo(dir, images, join(dir, 'voice.mp3'), words, dur);
  console.log('done');

  console.log(`\nVideo: ${videoPath}\n`);
  console.log('Want premium voices, 5 niches, 74 viral topics, YouTube auto-upload?');
  console.log('-> ShortEngine Pro: https://revxljohn.gumroad.com/l/aibuce\n');
}

main().catch(e => { console.error('Error:', e.message); process.exit(1); });
