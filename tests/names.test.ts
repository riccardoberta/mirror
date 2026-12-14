import { describe, expect, it } from 'vitest';
import { collisionKey, depthOf, isOfficeLockFile, parentOf, pathKey, toDestinationName, validateName, validateOneDriveName } from '../src/core/names.js';

describe('validateOneDriveName', () => {
  it('accepts ordinary names, including hidden ones and bundles', () => {
    for (const n of ['Report.pdf', '.gitignore', 'Photos 2024', 'Tesi (bozza) #2.docx', 'Notes.rtfd', 'Ciao — è ok.txt', 'a.b.c']) {
      expect(validateOneDriveName(n).ok, n).toBe(true);
    }
  });
  it('rejects forbidden characters', () => {
    for (const n of ['a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'a\\b', 'a\u0001b']) {
      expect(validateOneDriveName(n).ok, n).toBe(false);
    }
  });
  it('rejects reserved names and patterns', () => {
    for (const n of ['CON', 'con.txt', 'LPT1', 'NUL', '.lock', 'desktop.ini', '~$doc.docx', 'a_vti_b', '.', '..']) {
      expect(validateOneDriveName(n).ok, n).toBe(false);
    }
  });
  it('rejects leading/trailing whitespace and trailing period', () => {
    expect(validateOneDriveName(' a').ok).toBe(false);
    expect(validateOneDriveName('a ').ok).toBe(false);
    expect(validateOneDriveName('a.').ok).toBe(false);
    expect(validateOneDriveName('x'.repeat(256)).ok).toBe(false);
  });
});

describe('validateName for a Windows disk', () => {
  it('takes the names that only OneDrive and SharePoint refuse', () => {
    for (const n of ['.lock', 'desktop.ini', 'Desktop.ini', 'a_vti_b', '~$folder']) {
      expect(validateName(n, 'windows').ok, n).toBe(true);
      expect(validateName(n, 'onedrive').ok, n).toBe(false);
      expect(validateName(n).ok, n).toBe(false);
    }
  });
  it('still refuses what Windows refuses', () => {
    for (const n of ['CON', 'con.txt', 'LPT1', 'NUL', '.', '..', 'a.', 'a ', 'a\u0001b', 'a:b', 'x'.repeat(256)]) {
      expect(validateName(n, 'windows').ok, n).toBe(false);
    }
  });
});

describe('toDestinationName', () => {
  it('substitutes every character the destination forbids with its full-width look-alike', () => {
    expect(toDestinationName('a"b*c:d<e>f?g\\h|i')).toBe('a＂b＊c：d＜e＞f？g＼h｜i');
    expect(toDestinationName('Gestione Domande Procedure Selettive | Servizi Online.webloc')).toBe('Gestione Domande Procedure Selettive ｜ Servizi Online.webloc');
    expect(toDestinationName('LETTERE PER L?ESTRAZIONE.pdf')).toBe('LETTERE PER L？ESTRAZIONE.pdf');
  });
  it('yields a name the destination accepts, of the same length', () => {
    for (const n of ['a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'a\\b', '??', 'what? | why?.txt']) {
      expect(validateOneDriveName(toDestinationName(n)).ok, n).toBe(true);
      expect(toDestinationName(n).length).toBe(n.length);
    }
  });
  it('leaves other names alone, including ones that already contain a full-width character', () => {
    for (const n of ['Report.pdf', 'Ciao — è ok.txt', 'già？fatto.txt', '.gitignore']) expect(toDestinationName(n)).toBe(n);
    expect(toDestinationName(toDestinationName('a?b'))).toBe(toDestinationName('a?b'));
  });
  it('does not make the other invalid names valid', () => {
    for (const n of ['CON', 'a.', ' a', 'a\u0001b']) expect(validateOneDriveName(toDestinationName(n)).ok, n).toBe(false);
  });
  it('recognises Office lock files', () => {
    expect(isOfficeLockFile('~$missione esame finale15ciclo.doc')).toBe(true);
    expect(isOfficeLockFile('~ report.docx')).toBe(false);
    expect(isOfficeLockFile('report~$.docx')).toBe(false);
  });
});

describe('keys', () => {
  it('collision keys ignore case and Unicode normalization', () => {
    expect(collisionKey('Café')).toBe(collisionKey('café'));
    expect(collisionKey('README')).toBe(collisionKey('readme'));
    expect(collisionKey('a')).not.toBe(collisionKey('b'));
  });
  it('path helpers', () => {
    expect(pathKey('Docs/Sub/File.TXT')).toBe('docs/sub/file.txt');
    expect(parentOf('a/b/c')).toBe('a/b');
    expect(parentOf('a')).toBe('');
    expect(depthOf('')).toBe(0);
    expect(depthOf('a/b')).toBe(2);
  });
});
