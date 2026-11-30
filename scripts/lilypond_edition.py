"""Prepare a publisher's LilyPond score as one editable file for the browser."""
from pathlib import Path
import json
import re

INCLUDE = re.compile(r'(?m)^([ \t]*)\\include\s+"([^"\n]+)"')


def read_edition(root, entry, part=None):
    root = Path(root).resolve()
    main = (root / entry).resolve()
    lesson_music = []

    def expand(path, parents):
        if not path.is_relative_to(root) or path in parents:
            raise ValueError(f'Invalid LilyPond include in {entry}')
        data = path.read_bytes()
        try:
            source = data.decode('utf-8-sig')
        except UnicodeDecodeError:
            source = data.decode('latin-1')

        if path == main and part and 'lesson' in part:
            # Clementi's original book provides one layout include per complete
            # piece. Keep a minuet and its trio, or a theme and variations, together.
            includes = part['lesson']
            if not includes or not all(
                re.fullmatch(r'ilys/clementi-op42-lyt-L\d{2}-[a-z0-9-]+\.ily', name)
                and ('\\include "' + name + '"') in source
                for name in includes
            ):
                raise ValueError('Missing Clementi lesson in ' + entry)
            if not all(isinstance(part.get(key), str) and part[key].strip()
                       for key in ('title', 'composer')):
                raise ValueError('Missing Clementi lesson attribution')
            header = '\\header {\n' + '\n'.join(
                f'  {key} = {json.dumps(part[key], ensure_ascii=False)}'
                for key in ('title', 'composer')) + '\n}\n'
            source = '\\version "2.16.1"\n' + header + '\n'.join(
                '\\include "' + name + '"' for name in includes) + '\n'
        elif path == main and part:
            # This publisher supplies some numbered pieces in a single book.
            # Select the matching original parts file and its two score variables.
            commands = [part['layout'], part['playback']]
            if not all(('\\' + command) in source.splitlines() for command in commands):
                raise ValueError('Missing selection in source book: ' + entry)
            keep = [line for line in source.splitlines() if
                    line.startswith(('\\version', '\\language')) or
                    line.strip() in ('\\include "includes/header-paper.ily"',
                                      '\\include "' + part['include'] + '"')]
            if not any(part['include'] in line for line in keep):
                raise ValueError('Missing included music: ' + entry)
            source = '% Individual piece from the publisher’s collected edition.\n' + '\n'.join(
                keep + ['\\' + command for command in commands]) + '\n'

        def insert(match):
            name = match[2]
            for directory in (path.parent, main.parent):
                child = (directory / name).resolve()
                if not child.is_relative_to(root):
                    continue
                if not child.is_file() and child.parent.is_dir():
                    # Some historical editions used capitals that differ from the archive.
                    matches = [f for f in child.parent.iterdir() if f.name.casefold() == child.name.casefold()]
                    if len(matches) == 1:
                        child = matches[0].resolve()
                if child.is_relative_to(root) and child.is_file():
                    return '\n' + expand(child, parents | {path}) + '\n'
            # Language names and LilyPond's standard library are supplied by the compiler.
            return match[0]

        if part and 'lesson' in part and path.name.startswith('clementi-op42-lyt-'):
            if path.name == 'clementi-op42-lyt-L14-couperin.ily':
                # The following markup is an ornament demonstration, outside the piece.
                source = source.split('\n\\markup', 1)[0]
            score_sections = source.split('\\score', 1)
            if len(score_sections) != 2 or '\\layout' not in score_sections[1]:
                raise ValueError('Unexpected Clementi lesson layout in ' + entry)
            music = score_sections[1].lstrip().removeprefix('{').split('\\layout', 1)[0]
            lesson_music.append(music)
        return INCLUDE.sub(insert, source.replace('\r\n','\n'))

    note = '% Pianora edition: local includes expanded into one file for browser use.\n'
    source = expand(main, set())
    if part and 'lesson' in part:
        # One playback score preserves a complete minuet/trio or variation set.
        source += '\n\\score { \\unfoldRepeats {\n' + '\n'.join(lesson_music) + '\n} \\midi {} }\n'
        # Guile 3 removed this closure builder. Preserve the original sum of the
        # two alignment callbacks using an ordinary grob callback.
        source, repairs = re.subn(
            r'#\(ly:make-simple-closure\s+`\(,\+\s+'
            r',\(ly:make-simple-closure \(list\s+'
            r'ly:self-alignment-interface::centered-on-x-parent\)\)\s+'
            r',\(ly:make-simple-closure \(list\s+'
            r'ly:self-alignment-interface::x-aligned-on-self\)\)\)\)',
            '#(lambda (grob)\n'
            '    (+ (ly:self-alignment-interface::centered-on-x-parent grob)\n'
            '       (ly:self-alignment-interface::x-aligned-on-self grob)))', source)
        if not repairs:
            raise ValueError('Missing historical Clementi alignment helper')
        note += ('% Clementi, Introduction to the Art of Playing on the Piano Forte, Op. 42.\n'
                 '% Typeset by Javier Ruiz-Alma, Mutopia 1938.\n'
                 '% CC BY-SA 4.0, https://creativecommons.org/licenses/by-sa/4.0/\n'
                 '% Pianora adaptation: individual piece and Guile 3 alignment callback.\n')
    return (note + source).encode('utf-8')
