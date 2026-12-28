// Load test with CapacityLab. Every run is charged: start this job by hand ("Script Path": load-test.Jenkinsfile).
// The key is a "Secret text" credential with the id capacitylab-key; add the secrets {{folder}}/ declares the same way.
// Do not build pull requests from forks with this job: they must not see the secrets.
pipeline {
  agent any
  parameters { string(name: 'PROFILE', defaultValue: 'release', description: 'A profile of {{folder}}/') }
  options {
    disableConcurrentBuilds() // one run against the stand at a time
    timeout(time: 2, unit: 'HOURS') // longer than the run and the wait for its slot
  }
  environment {
    CAPACITYLAB_KEY = credentials('capacitylab-key')
    PATH = "${env.WORKSPACE}/.capacitylab:${env.PATH}"
  }
  stages {
    stage('Load test') {
      steps {
        sh 'curl -fsSL https://github.com/CapacityLove/capacitylab/releases/latest/download/install.sh | sh -s -- --version {{version}} --dir "$WORKSPACE/.capacitylab"'
        // exec: an aborted build reaches the CLI, and it stops the run.
        sh '''
          exec capacitylab-load run ./{{folder}} --cloud --profile "$PROFILE" --tag "$GIT_COMMIT" --wait-for-slot 30m \
            --markdown capacitylab.md --summary capacitylab.json --junit capacitylab.xml
        '''
      }
    }
  }
  post {
    always {
      junit testResults: 'capacitylab.xml', allowEmptyResults: true
      archiveArtifacts artifacts: 'capacitylab.md, capacitylab.json', allowEmptyArchive: true
    }
  }
}
