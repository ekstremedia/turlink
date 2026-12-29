# Practise the route catalogue

Ten steps that take you through what an import of marked trails can answer: a refusal, a first publication, a file that
is held and a question only a person can answer. The trails are invented, in the shape of Kartverket's file.

Use an empty database, set up as [the runbook's first step](route-catalogue.md#1-before-the-first-write-which-machine-which-database)
says. Then write the files into a directory of your choice:

```shell
make routes-practice dir=/tmp/routes
```

Give them in this order. Each file goes in with `make routes-sync file=/tmp/routes/<name> reference=practice`.

| | Give | Answer |
| --- | --- | --- |
| 1 | `damaged.zip`, a cut copy | `failed` `archive_corrupt` |
| 2 | `without-cycling.zip`, no cycle route | `refused` `family_missing:cycle` |
| 3 | `first.zip`, 33 routes | `held` `first_publication` |
| 4 | publish it ([the first run](route-catalogue.md#4-the-first-run)) | `published` |
| 5 | `first.zip` again | `unchanged` |
| 6 | `renamed.zip`, route 1 has a new name | `published` |
| 7 | `renamed-again.zip`, so has route 3 | `published` |
| 8 | `fewer-walks.zip`, ten walks gone | `held` `activity_drop:walking` |
| 9 | `renumbered.zip`, route 5 has another number | `held` `identity_questions=1` |
| 10 | answer `yes` ([a held file](route-catalogue.md#9-a-held-file)), then `renumbered.zip` | `published` |

`bin/routes-practice.sh` makes the files, the same bytes every time. `tests/route_releases.rs` runs this table and holds
the answers.
