import { t, LocalizedError } from '../i18n';
import { convertMidiToMusicXml } from './midiToMusicXml';
import { renderMusicXmlToSvgPages } from './musicXmlSheet';
import type { ImportedScoreData } from './scoreImport';

export function importedSheetLoader(imported: Pick<ImportedScoreData, 'midiFile' | 'musicXmlText' | 'title' | 'composer'>) {
  const render = async () => {
    let xml = imported.musicXmlText;
    if (imported.midiFile) {
      xml = convertMidiToMusicXml(await imported.midiFile.arrayBuffer(), {
        title: imported.title,
        creator: imported.composer === t("MIDI 导入") ? '' : imported.composer,
        muteChannels: [9], // The piano playback path also excludes percussion.
      });
    }
    if (!xml) throw new LocalizedError("缺少可排版的乐谱数据");
    return renderMusicXmlToSvgPages(xml);
  };
  let pending: Promise<string[]> | null = null;
  return () => {
    pending ??= render().catch(err => {
      pending = null;
      throw err;
    });
    return pending;
  };
}
