"""Refresh supplemental discovery metadata from restored, checksum-matching catalog editions.
Pass one or more directory roots containing the published relative file paths.
"""
import hashlib
import json
import re
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

root = Path(__file__).resolve().parents[1]
roots = [root/'catalog/seed/files', *map(Path, sys.argv[1:])]
path = root/'catalog/score-facts.json'
facts = json.loads(path.read_text())
keys = {
    'major': 'Cb Gb Db Ab Eb Bb F C G D A E B F# C#'.split(),
    'minor': 'Ab Eb Bb F C G D A E B F# C# G# D# A#'.split(),
}

def xml_facts(file):
    if file.suffix == '.mxl':
        with zipfile.ZipFile(file) as z:
            item = ET.fromstring(z.read('META-INF/container.xml')).find('.//{*}rootfile')
            score = ET.fromstring(z.read(item.attrib['full-path']))
    else:
        score = ET.parse(file).getroot()
    part = score.find('part')
    if part is None:
        return {}
    result = {}
    attrs = part.find('measure/attributes')
    if attrs is not None:
        meter = attrs.find('time')
        if meter is not None and meter.findtext('beats') and meter.findtext('beat-type'):
            result['meter'] = meter.findtext('beats') + '/' + meter.findtext('beat-type')
        mode = attrs.findtext('key/mode')
        fifths = attrs.findtext('key/fifths')
        if mode in keys and fifths and -7 <= int(fifths) <= 7:
            result.update(key=mode, tonic=keys[mode][int(fifths)+7])
    # A written duration is reliable for this subset: explicit constant opening tempo,
    # no repeat/jump instructions. Durations use the score cursor, including rests and pickups.
    tempos = {s.get('tempo') for s in score.iter('sound') if s.get('tempo')}
    first = part.find('measure')
    if (len(tempos) != 1 or first is None or not any(x.get('tempo') for x in first.iter('sound'))
        or any(x.tag in ('repeat','ending') for x in score.iter())
        or any(set(x.attrib) & {'dacapo','dalsegno','tocoda'} for x in score.iter('sound'))):
        return result
    bpm = float(tempos.pop())
    if bpm <= 0:
        return result
    divisions, beats = 1, 0
    for m in part.findall('measure'):
        cursor, end = 0, 0
        for el in m:
            if el.tag == 'attributes':
                divisions = int(el.findtext('divisions', divisions))
            elif el.tag in ('note','backup','forward'):
                duration = float(el.findtext('duration',0))/divisions
                if el.tag == 'backup':
                    cursor -= duration
                elif el.find('chord') is None:
                    cursor += duration
                    end = max(end,cursor)
        beats += end
    if beats:
        result['seconds'] = round(beats*60/bpm)
    return result

def lily_facts(file):
    source = file.read_text(errors='replace')
    result = {}
    styles = re.findall(r'^\s*style\s*=\s*"(Baroque|Classical|Romantic)"',source,re.M)
    if styles:
        result['style'] = styles[0].lower()
    meters = set(re.findall(r'\\time\s+(\d+/\d+)',source))
    if len(meters)==1:
        result['meter'] = meters.pop()
    return result

for manifest in [root/'catalog/seed/manifest.json', *sorted((root/'catalog/collections').glob('*.json'))]:
    for score in json.loads(manifest.read_text())['scores']:
        file = next((d/score['file'] for d in roots if (d/score['file']).is_file()),None)
        if not file or (score.get('sha256') and hashlib.sha256(file.read_bytes()).hexdigest()!=score['sha256']):
            continue
        if file.suffix in ('.mxl','.xml','.musicxml'):
            data = xml_facts(file)
        elif file.suffix == '.ly':
            data = lily_facts(file)
        else:
            continue
        if manifest.name == 'manifest.json' and score['id'] in facts:
            # Keep the manually checked opening keys and original-MIDI timings of the seed editions.
            data = {**data,**facts[score['id']]}
        if score['id'] == 'satie_gnossienne_1':
            data.pop('meter',None)
        if data:
            facts[score['id']] = data
path.write_text('{\n'+',\n'.join('  '+json.dumps(k)+': '+json.dumps(v,sort_keys=True) for k,v in sorted(facts.items()))+'\n}\n')
