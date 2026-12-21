# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Review additions without putting sensitive strings into the build log."""
import argparse
import re
from subprocess import check_output

RISK = re.compile(
    rb'-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----'
    rb'|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{32,}'
    rb'|[a-z]:[\\/]+Users[\\/]+(?!Public[\\/]|Default[\\/])[^\\/\s]+[\\/]',
    re.I,
)


def git(*args):
    return check_output(['git',*args])


def check(lines):
    risky = sum(1 for line in lines if line.startswith(b'+') and RISK.search(line))
    if risky:
        raise SystemExit(f'Inspect {risky} added lines for private keys, tokens or home paths locally.')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--ci',action='store_true')
    parser.add_argument('--base',default='')
    args = parser.parse_args()
    if git('ls-files','-ci','--exclude-standard','-z'):
        raise SystemExit('Ignored files tracked. Inspect git ls-files -ci --exclude-standard locally.')
    options = ['--no-ext-diff','--no-textconv','--unified=0','--no-color','--no-renames']
    if args.ci:
        revision = 'HEAD'
        if args.base and args.base.strip('0'):
            if not re.fullmatch('[0-9a-f]{40}',args.base):
                raise SystemExit('Invalid base revision.')
            revision = args.base+'..HEAD'
        for sha in git('rev-list',revision,*(['-1'] if revision=='HEAD' else [])).decode().splitlines():
            identity = git('show','-s','--format=%ae%n%ce',sha)
            if not all(line.endswith(b'@users.noreply.github.com') for line in identity.splitlines()):
                print('::warning::Review author and committer email visibility locally.')
            check(git('show','--format=','--diff-merges=first-parent',*options,sha).splitlines())
    else:
        for name in ('GIT_AUTHOR_IDENT','GIT_COMMITTER_IDENT'):
            if not re.search(rb'<[^<>]+@users\.noreply\.github\.com>',git('var',name)):
                print('Review the public email in '+name+' before committing.')
        check(git('diff','--cached',*options).splitlines())
    print('Repository checks passed.')


if __name__=='__main__':
    main()
